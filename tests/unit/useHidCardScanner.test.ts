import {
  isTextEntryElement,
  normalizeScannedSerial,
  SCAN_ENTER_GUARD_MS,
  useHidCardScanner,
  type UseHidCardScannerOptions
} from "@/hooks/useHidCardScanner";
import { DEFAULT_HID_CONFIG, type HidConfig } from "@/lib/cbtf/schemas";
import { act, renderHook } from "@testing-library/react";

const T0 = new Date("2026-12-20T15:00:00Z").getTime();

function config(overrides: Partial<HidConfig> = {}): HidConfig {
  return { ...DEFAULT_HID_CONFIG, ...overrides };
}

/** Dispatch a keydown on `target` (default: body) and return the event. */
function key(k: string, target: EventTarget = document.body, init: KeyboardEventInit = {}): KeyboardEvent {
  const e = new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true, ...init });
  act(() => {
    target.dispatchEvent(e);
  });
  return e;
}

/** Type `text` with `gapMs` between keys, then the terminator after `gapMs`; returns the terminator event. */
function burst(
  text: string,
  { gapMs = 5, terminator = "Enter", target }: { gapMs?: number; terminator?: string; target?: EventTarget } = {}
): KeyboardEvent {
  for (const ch of text) {
    key(ch, target);
    jest.advanceTimersByTime(gapMs);
  }
  return key(terminator, target);
}

function setup(opts: Partial<UseHidCardScannerOptions> = {}) {
  const onScan = jest.fn();
  const hook = renderHook((props: UseHidCardScannerOptions) => useHidCardScanner(props), {
    initialProps: { hidConfig: config(), enabled: true, onScan, ...opts }
  });
  return { onScan, ...hook };
}

let hasFocus: jest.SpyInstance;

beforeEach(() => {
  jest.useFakeTimers();
  jest.setSystemTime(T0);
  hasFocus = jest.spyOn(document, "hasFocus").mockReturnValue(true);
});

afterEach(() => {
  hasFocus.mockRestore();
  jest.useRealTimers();
  document.body.innerHTML = "";
  (document.activeElement as HTMLElement | null)?.blur?.();
});

describe("window focus (two-window desk)", () => {
  it("starts armed when the document has focus", () => {
    const { result } = setup();
    expect(result.current.status).toBe("armed");
  });

  it("starts unfocused when the document does not have focus", () => {
    hasFocus.mockReturnValue(false);
    const { result } = setup();
    expect(result.current.status).toBe("window_unfocused");
  });

  it("flips to window_unfocused on window blur and back to armed on focus", () => {
    const { result } = setup();
    act(() => {
      window.dispatchEvent(new FocusEvent("blur"));
    });
    expect(result.current.status).toBe("window_unfocused");
    act(() => {
      window.dispatchEvent(new FocusEvent("focus"));
    });
    expect(result.current.status).toBe("armed");
  });

  it("ignores keystrokes while the window is unfocused", () => {
    const { onScan } = setup();
    act(() => {
      window.dispatchEvent(new FocusEvent("blur"));
    });
    const enter = burst("12345678");
    expect(onScan).not.toHaveBeenCalled();
    expect(enter.defaultPrevented).toBe(false);
  });
});

describe("burst capture", () => {
  it("captures a fast burst ending in Enter", () => {
    const { onScan, result } = setup();
    burst("12345678");
    expect(onScan).toHaveBeenCalledTimes(1);
    expect(onScan).toHaveBeenCalledWith("12345678");
    expect(result.current.lastScanAt).toBe(T0 + 8 * 5);
  });

  it("ignores slow human typing", () => {
    const { onScan, result } = setup();
    const enter = burst("12345678", { gapMs: 120 });
    expect(onScan).not.toHaveBeenCalled();
    expect(enter.defaultPrevented).toBe(false);
    expect(result.current.lastScanAt).toBeNull();
  });

  it("drops the slow prefix of a burst: only keys within max_inter_key_ms count", () => {
    const { onScan } = setup();
    key("9");
    jest.advanceTimersByTime(500);
    burst("12345678");
    expect(onScan).toHaveBeenCalledWith("12345678");
  });

  it("ignores Enter that comes too long after the last key", () => {
    const { onScan } = setup();
    for (const ch of "12345678") {
      key(ch);
      jest.advanceTimersByTime(5);
    }
    jest.advanceTimersByTime(200);
    const enter = key("Enter");
    expect(onScan).not.toHaveBeenCalled();
    expect(enter.defaultPrevented).toBe(false);
  });

  it("uses Tab as the terminator when configured", () => {
    const { onScan } = setup({ hidConfig: config({ terminator: "Tab" }) });
    const enter = burst("12345678", { terminator: "Enter" });
    expect(onScan).not.toHaveBeenCalled();
    expect(enter.defaultPrevented).toBe(false);
    const tab = burst("12345678", { terminator: "Tab" });
    expect(onScan).toHaveBeenCalledWith("12345678");
    expect(tab.defaultPrevented).toBe(true);
  });

  it("does nothing when disabled", () => {
    const { onScan } = setup({ enabled: false });
    const enter = burst("12345678");
    expect(onScan).not.toHaveBeenCalled();
    expect(enter.defaultPrevented).toBe(false);
  });

  it("modifier chords break a burst", () => {
    const { onScan } = setup();
    for (const ch of "1234") {
      key(ch);
      jest.advanceTimersByTime(5);
    }
    key("c", document.body, { ctrlKey: true });
    jest.advanceTimersByTime(5);
    for (const ch of "5678") {
      key(ch);
      jest.advanceTimersByTime(5);
    }
    key("Enter");
    expect(onScan).not.toHaveBeenCalled();
  });
});

describe("trailing terminator suppression", () => {
  it("prevents default and stops propagation of the burst's Enter", () => {
    setup();
    const button = document.createElement("button");
    const onClick = jest.fn();
    const bubbleListener = jest.fn();
    button.addEventListener("click", onClick);
    document.body.appendChild(button);
    document.addEventListener("keydown", bubbleListener);
    button.focus();

    const enter = burst("12345678", { target: button });
    expect(enter.defaultPrevented).toBe(true);
    // stopPropagation in window's capture phase keeps the event from reaching the document.
    expect(bubbleListener).not.toHaveBeenCalledWith(expect.objectContaining({ key: "Enter" }));
    expect(onClick).not.toHaveBeenCalled();
    document.removeEventListener("keydown", bubbleListener);
  });

  it("swallows the Enter of an out-of-range burst too, without calling onScan", () => {
    const { onScan, result } = setup();
    const enter = burst("123");
    expect(enter.defaultPrevented).toBe(true);
    expect(onScan).not.toHaveBeenCalled();
    expect(result.current.lastScanAt).not.toBeNull();
  });

  it("does not swallow a lone Enter", () => {
    setup();
    const enter = key("Enter");
    expect(enter.defaultPrevented).toBe(false);
  });

  it("isWithinScanGuard is true for 500 ms after a burst", () => {
    const { result } = setup();
    expect(result.current.isWithinScanGuard()).toBe(false);
    burst("12345678");
    expect(result.current.isWithinScanGuard()).toBe(true);
    jest.advanceTimersByTime(SCAN_ENTER_GUARD_MS - 1);
    expect(result.current.isWithinScanGuard()).toBe(true);
    jest.advanceTimersByTime(1);
    expect(result.current.isWithinScanGuard()).toBe(false);
  });
});

describe("text inputs pause the scanner", () => {
  it("pauses while a text input is focused and re-arms on Escape", () => {
    const { result, onScan } = setup();
    const input = document.createElement("input");
    input.type = "text";
    document.body.appendChild(input);

    act(() => input.focus());
    expect(result.current.status).toBe("paused_input");

    const enter = burst("12345678", { target: input });
    expect(onScan).not.toHaveBeenCalled();
    expect(enter.defaultPrevented).toBe(false);

    key("Escape", input);
    expect(document.activeElement).not.toBe(input);
    expect(result.current.status).toBe("armed");

    burst("12345678");
    expect(onScan).toHaveBeenCalledWith("12345678");
  });

  it("pauses for textarea, select and contenteditable", () => {
    const { result } = setup();
    const textarea = document.createElement("textarea");
    const select = document.createElement("select");
    document.body.append(textarea, select);
    act(() => textarea.focus());
    expect(result.current.status).toBe("paused_input");
    act(() => select.focus());
    expect(result.current.status).toBe("paused_input");
    act(() => select.blur());
    expect(result.current.status).toBe("armed");

    const div = document.createElement("div");
    div.contentEditable = "true";
    // jsdom does not implement isContentEditable.
    Object.defineProperty(div, "isContentEditable", { value: true });
    expect(isTextEntryElement(div)).toBe(true);
  });

  it("does not pause for checkboxes, radios or buttons", () => {
    for (const type of ["checkbox", "radio", "button", "submit"]) {
      const input = document.createElement("input");
      input.type = type;
      expect(isTextEntryElement(input)).toBe(false);
    }
    expect(isTextEntryElement(document.createElement("button"))).toBe(false);
  });

  it("keeps capturing in the dedicated scan input", () => {
    const { result, onScan } = setup();
    const input = document.createElement("input");
    input.setAttribute("data-cbtf-scan-input", "true");
    document.body.appendChild(input);
    act(() => input.focus());
    expect(result.current.status).toBe("armed");
    const enter = burst("12345678", { target: input });
    expect(onScan).toHaveBeenCalledWith("12345678");
    expect(enter.defaultPrevented).toBe(true);
  });

  it("window blur wins over a focused input", () => {
    const { result } = setup();
    const input = document.createElement("input");
    document.body.appendChild(input);
    act(() => input.focus());
    act(() => {
      window.dispatchEvent(new FocusEvent("blur"));
    });
    expect(result.current.status).toBe("window_unfocused");
  });
});

describe("normalization", () => {
  it("strips the configured prefix and suffix", () => {
    const { onScan } = setup({ hidConfig: config({ strip_prefix: ";", strip_suffix: "?" }) });
    burst(";12345678?");
    expect(onScan).toHaveBeenCalledWith("12345678");
  });

  it("leaves serials without the prefix/suffix alone", () => {
    expect(normalizeScannedSerial("12345678", config({ strip_prefix: ";", strip_suffix: "?" }))).toBe("12345678");
  });

  it("enforces min_length and max_length after stripping", () => {
    const cfg = config({ min_length: 6, max_length: 10, strip_prefix: "%" });
    expect(normalizeScannedSerial("%12345", cfg)).toBeNull();
    expect(normalizeScannedSerial("%123456", cfg)).toBe("123456");
    expect(normalizeScannedSerial("1234567890", cfg)).toBe("1234567890");
    expect(normalizeScannedSerial("12345678901", cfg)).toBeNull();

    const { onScan } = setup({ hidConfig: cfg });
    burst("12345");
    burst("12345678901");
    expect(onScan).not.toHaveBeenCalled();
    burst("123456");
    expect(onScan).toHaveBeenCalledWith("123456");
  });
});

describe("debounce", () => {
  it("drops the same serial within debounce_ms but still records the burst", () => {
    const { onScan, result } = setup({ hidConfig: config({ debounce_ms: 3000 }) });
    burst("12345678");
    jest.advanceTimersByTime(1000);
    const second = burst("12345678");
    expect(onScan).toHaveBeenCalledTimes(1);
    expect(second.defaultPrevented).toBe(true);
    expect(result.current.isWithinScanGuard()).toBe(true);
  });

  it("accepts the same serial after debounce_ms", () => {
    const { onScan } = setup({ hidConfig: config({ debounce_ms: 3000 }) });
    burst("12345678");
    jest.advanceTimersByTime(3100);
    burst("12345678");
    expect(onScan).toHaveBeenCalledTimes(2);
  });

  it("accepts a different serial immediately", () => {
    const { onScan } = setup();
    burst("12345678");
    jest.advanceTimersByTime(100);
    burst("87654321");
    expect(onScan).toHaveBeenNthCalledWith(1, "12345678");
    expect(onScan).toHaveBeenNthCalledWith(2, "87654321");
  });
});

describe("privacy", () => {
  it("never logs the serial", () => {
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((m) =>
      jest.spyOn(console, m).mockImplementation(() => {})
    );
    setup();
    burst("SECRET123");
    burst("12");
    for (const spy of spies) {
      expect(spy).not.toHaveBeenCalled();
      spy.mockRestore();
    }
  });
});
