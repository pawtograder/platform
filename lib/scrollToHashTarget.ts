/** Input that means the user has taken over scrolling, so a pending deep-link scroll must stop. */
const USER_SCROLL_EVENTS = ["wheel", "touchstart", "keydown", "pointerdown"] as const;

/**
 * Custom window event dispatched to re-trigger scrolling for a hash target whose fragment is
 * already active (so the browser will not fire `hashchange`).
 */
export const HASH_TARGET_SCROLL_EVENT = "pawtograder:scroll-to-hash-target";

/**
 * Ask the mounted `useScrollToHashTarget` hook for `targetId` to scroll its target into view.
 */
export function requestHashTargetScroll(targetId: string): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent<string>(HASH_TARGET_SCROLL_EVENT, { detail: targetId }));
}

export type HashScrollOptions = {
  /** How often to look for the target and re-check its position. */
  pollMs?: number;
  /** Give up if the target has not rendered within this long. */
  waitMs?: number;
  /** After the first scroll, keep the target centered for this long while late content shifts the layout. */
  settleMs?: number;
};

/**
 * Scrolls the element with DOM id `targetId` into view when the URL hash is `#targetId`.
 *
 * The browser's own anchor jump runs once, at load, before client data renders the target, and a
 * single delayed `scrollIntoView` lands wherever the target sat at that moment. Content that loads
 * afterwards (other rubric checks, test results, the file viewer) then pushes the target away. This
 * waits for the target to appear, scrolls to it, and re-centers it whenever it moves during the
 * settle window. It stops early when the hash changes or the user scrolls, clicks or types.
 *
 * @returns a cleanup function that cancels any pending work.
 */
export function scrollToHashTargetWhenReady(
  targetId: string,
  getElement: () => HTMLElement | null = () => document.getElementById(targetId),
  { pollMs = 100, waitMs = 10_000, settleMs = 1_500 }: HashScrollOptions = {}
): () => void {
  if (typeof window === "undefined" || window.location.hash !== `#${targetId}`) {
    return () => {};
  }

  const startedAt = Date.now();
  let firstScrollAt: number | null = null;
  let lastTop: number | null = null;
  let stopped = false;

  const stop = () => {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
    for (const type of USER_SCROLL_EVENTS) {
      window.removeEventListener(type, stop, true);
    }
  };

  const tick = () => {
    if (stopped) return;
    if (window.location.hash !== `#${targetId}`) {
      stop();
      return;
    }
    const now = Date.now();
    // Checked before looking for the target: one that rendered, was scrolled to and then unmounted
    // would otherwise keep the interval running forever.
    if (firstScrollAt !== null && now - firstScrollAt >= settleMs) {
      stop();
      return;
    }
    const element = getElement();
    if (!element || !element.isConnected) {
      if (firstScrollAt === null && now - startedAt >= waitMs) stop();
      return;
    }
    const top = element.getBoundingClientRect().top;
    if (lastTop === null || Math.abs(top - lastTop) > 1) {
      // Instant rather than smooth: a smooth scroll is still moving on the next tick, which would
      // read as a layout shift and restart it.
      element.scrollIntoView({ behavior: "auto", block: "center" });
      lastTop = element.getBoundingClientRect().top;
      firstScrollAt ??= now;
    }
  };

  const timer = setInterval(tick, pollMs);
  for (const type of USER_SCROLL_EVENTS) {
    window.addEventListener(type, stop, { capture: true, passive: true });
  }
  tick();
  return stop;
}
