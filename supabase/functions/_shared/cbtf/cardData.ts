/**
 * Card-reader output normalization, shared by the proctor desk's keyboard-wedge scanner
 * (`hooks/useHidCardScanner.ts`) and the `prairietest-card-lookup` edge function, so a card read at
 * either place reaches Khoury Admin as the same serial.
 *
 * Pure, with no imports: Node (Jest, Next.js) and Deno both load this file.
 *
 * The settings come from the center's `testing_centers.hid_config` (see `hidConfigSchema` in
 * `lib/cbtf/schemas.ts`); only the fields used here are named.
 */

export type CardDataNormalizationConfig = {
  min_length: number;
  max_length: number;
  strip_prefix: string;
  strip_suffix: string;
};

/** Longest `card_data` the PrairieTest API accepts, in UTF-16 code units (hid_config caps at 256). */
export const MAX_CARD_DATA_LENGTH = 256;

/**
 * The desk scanner's rule: strip the configured prefix, then suffix, then surrounding whitespace;
 * null if the result is outside `[min_length, max_length]`.
 */
export function normalizeScannedSerial(raw: string, config: CardDataNormalizationConfig): string | null {
  let s = raw;
  if (config.strip_prefix && s.startsWith(config.strip_prefix)) s = s.slice(config.strip_prefix.length);
  if (config.strip_suffix && s.endsWith(config.strip_suffix)) s = s.slice(0, s.length - config.strip_suffix.length);
  s = s.trim();
  if (s.length < config.min_length || s.length > config.max_length) return null;
  return s;
}

/**
 * Card data as another system captured it (PrairieTest's check-in screen), which may still carry
 * the reader's terminator (CR, LF or Tab) and surrounding spaces that the desk scanner never sees.
 * Trims those, rejects any other control character, then applies `normalizeScannedSerial`.
 */
export function normalizeCardData(raw: string, config: CardDataNormalizationConfig): string | null {
  const trimmed = raw.trim();
  // deno-lint-ignore no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) return null;
  return normalizeScannedSerial(trimmed, config);
}
