"use client";

/**
 * Keyboard-wedge USB HID card reader capture for the CBTF check-in desk
 * (docs/cbtf-proctoring/adr-architecture.md, decision 4).
 *
 * A wedge reader types the card serial as a burst of keystrokes followed by a terminator key, into
 * whichever OS window has focus. This hook listens on `window` (capture phase, so it runs before
 * React and before a focused button's default action) and reports one of three statuses:
 *
 * - `window_unfocused`: the browser window lost focus, usually because the proctor clicked into
 *   PrairieTest (Window 1). Taps go to that window, so the desk must say so loudly.
 * - `paused_input`: focus is in a text field (note, search). Keystrokes belong to that field.
 *   Escape blurs the field and re-arms. The dedicated scan input (`data-cbtf-scan-input="true"`)
 *   does not pause capture.
 * - `armed`: taps are captured.
 *
 * A burst is a run of printable keys, each within `max_inter_key_ms` of the previous, ended by
 * `terminator`. The terminator of a burst is always swallowed (`preventDefault` +
 * `stopPropagation`), valid or not, so a reader's trailing Enter never activates a focused button.
 * Slow typing never forms a burst. A serial identical to the previous one within `debounce_ms` is
 * dropped (a double tap). `lastScanAt` is set on every burst, including dropped ones, so callers
 * can ignore a stray Enter right after a tap.
 *
 * Serials are passed to `onScan` and kept nowhere else. Nothing here logs them.
 */
import type { HidConfig } from "@/lib/cbtf/schemas";
import { useCallback, useEffect, useRef, useState } from "react";

export type HidScannerStatus = "armed" | "paused_input" | "window_unfocused";

export const CBTF_SCAN_INPUT_ATTRIBUTE = "data-cbtf-scan-input";

/** How long after a scan burst a plain Enter is treated as reader noise, not a confirm. */
export const SCAN_ENTER_GUARD_MS = 500;

/** Input types that take typed text. Checkboxes, radios and buttons do not pause the scanner. */
const TEXT_INPUT_TYPES = new Set([
  "text",
  "search",
  "email",
  "number",
  "tel",
  "url",
  "password",
  "date",
  "datetime-local",
  "month",
  "time",
  "week"
]);

/** True for an element that takes typed text (and is not the dedicated scan input). */
export function isTextEntryElement(el: EventTarget | null | undefined): boolean {
  if (!el || !(el instanceof HTMLElement)) return false;
  if (el.getAttribute(CBTF_SCAN_INPUT_ATTRIBUTE) === "true") return false;
  if (el.isContentEditable) return true;
  if (el.tagName === "TEXTAREA" || el.tagName === "SELECT") return true;
  if (el.tagName === "INPUT") return TEXT_INPUT_TYPES.has(((el as HTMLInputElement).type || "text").toLowerCase());
  return false;
}

/** Strip the configured prefix/suffix and surrounding whitespace; null if the length is out of range. */
export function normalizeScannedSerial(raw: string, config: HidConfig): string | null {
  let s = raw;
  if (config.strip_prefix && s.startsWith(config.strip_prefix)) s = s.slice(config.strip_prefix.length);
  if (config.strip_suffix && s.endsWith(config.strip_suffix)) s = s.slice(0, s.length - config.strip_suffix.length);
  s = s.trim();
  if (s.length < config.min_length || s.length > config.max_length) return null;
  return s;
}

function isPrintableKey(e: KeyboardEvent): boolean {
  return e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey;
}

export type UseHidCardScannerOptions = {
  hidConfig: HidConfig;
  /** When false, nothing is captured; status is still tracked. */
  enabled: boolean;
  onScan: (normalizedSerial: string) => void;
};

export type UseHidCardScannerResult = {
  status: HidScannerStatus;
  /** `Date.now()` of the last scan burst (including debounced and invalid ones), or null. */
  lastScanAt: number | null;
  /** True within `withinMs` (default 500 ms) of the last scan burst. Reads a ref, so it is current. */
  isWithinScanGuard: (withinMs?: number) => boolean;
};

export function useHidCardScanner({ hidConfig, enabled, onScan }: UseHidCardScannerOptions): UseHidCardScannerResult {
  const [windowFocused, setWindowFocused] = useState<boolean>(() =>
    typeof document !== "undefined" ? document.hasFocus() : true
  );
  const [textEntryFocused, setTextEntryFocused] = useState<boolean>(() =>
    typeof document !== "undefined" ? isTextEntryElement(document.activeElement) : false
  );
  const [lastScanAt, setLastScanAt] = useState<number | null>(null);

  const configRef = useRef(hidConfig);
  const onScanRef = useRef(onScan);
  const enabledRef = useRef(enabled);
  configRef.current = hidConfig;
  onScanRef.current = onScan;
  enabledRef.current = enabled;

  const bufferRef = useRef<string>("");
  const lastKeyAtRef = useRef<number>(0);
  const lastScanAtRef = useRef<number | null>(null);
  const lastEmittedRef = useRef<{ serial: string; at: number } | null>(null);
  const windowFocusedRef = useRef(windowFocused);

  useEffect(() => {
    if (typeof window === "undefined") return;

    const resetBuffer = () => {
      bufferRef.current = "";
      lastKeyAtRef.current = 0;
    };

    const onWindowFocus = (e: FocusEvent) => {
      if (e.target !== window) return;
      windowFocusedRef.current = true;
      setWindowFocused(true);
    };
    const onWindowBlur = (e: FocusEvent) => {
      if (e.target !== window) return;
      windowFocusedRef.current = false;
      setWindowFocused(false);
      resetBuffer();
    };
    const onFocusIn = (e: FocusEvent) => {
      setTextEntryFocused(isTextEntryElement(e.target));
      resetBuffer();
    };
    const onFocusOut = (e: FocusEvent) => {
      setTextEntryFocused(isTextEntryElement(e.relatedTarget));
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && isTextEntryElement(e.target)) {
        // Leave the field so the reader is armed again. The field keeps its text.
        (e.target as HTMLElement).blur();
        resetBuffer();
        return;
      }
      if (!enabledRef.current) return;
      if (isTextEntryElement(e.target)) return;
      if (!windowFocusedRef.current) return;

      const config = configRef.current;
      const now = Date.now();

      if (e.key === config.terminator) {
        const buffered = bufferRef.current;
        const fastEnough = lastKeyAtRef.current > 0 && now - lastKeyAtRef.current <= config.max_inter_key_ms;
        resetBuffer();
        // One character then Enter is a person pressing a key and Enter, not a reader.
        if (!fastEnough || buffered.length < 2) return;

        e.preventDefault();
        e.stopPropagation();
        lastScanAtRef.current = now;
        setLastScanAt(now);

        const serial = normalizeScannedSerial(buffered, config);
        if (serial === null) return;
        const last = lastEmittedRef.current;
        if (last && last.serial === serial && now - last.at < config.debounce_ms) return;
        lastEmittedRef.current = { serial, at: now };
        onScanRef.current(serial);
        return;
      }

      if (!isPrintableKey(e)) {
        resetBuffer();
        return;
      }
      if (lastKeyAtRef.current === 0 || now - lastKeyAtRef.current > config.max_inter_key_ms) {
        bufferRef.current = e.key;
      } else if (bufferRef.current.length < 512) {
        bufferRef.current += e.key;
      }
      lastKeyAtRef.current = now;
    };

    window.addEventListener("focus", onWindowFocus);
    window.addEventListener("blur", onWindowBlur);
    document.addEventListener("focusin", onFocusIn);
    document.addEventListener("focusout", onFocusOut);
    window.addEventListener("keydown", onKeyDown, { capture: true });

    // The window may have gained or lost focus between the first render and this effect.
    windowFocusedRef.current = document.hasFocus();
    setWindowFocused(windowFocusedRef.current);
    setTextEntryFocused(isTextEntryElement(document.activeElement));

    return () => {
      window.removeEventListener("focus", onWindowFocus);
      window.removeEventListener("blur", onWindowBlur);
      document.removeEventListener("focusin", onFocusIn);
      document.removeEventListener("focusout", onFocusOut);
      window.removeEventListener("keydown", onKeyDown, { capture: true });
      resetBuffer();
    };
  }, []);

  const isWithinScanGuard = useCallback((withinMs: number = SCAN_ENTER_GUARD_MS) => {
    const at = lastScanAtRef.current;
    return at !== null && Date.now() - at < withinMs;
  }, []);

  const status: HidScannerStatus = !windowFocused ? "window_unfocused" : textEntryFocused ? "paused_input" : "armed";

  return { status, lastScanAt, isWithinScanGuard };
}
