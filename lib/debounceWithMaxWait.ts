/**
 * A trailing debounce that still runs at least every `maxWaitMs` while calls keep arriving.
 * A plain trailing debounce can be put off forever by a steady stream of events (a bulk gradebook
 * recalculation sends a recalc-state change every few hundred milliseconds); this one fires
 * `waitMs` after the last call or `maxWaitMs` after the first call it is holding, whichever is
 * sooner. `cancel` drops a pending run.
 */
export function debounceWithMaxWait(
  fn: () => void,
  waitMs: number,
  maxWaitMs: number
): { schedule: () => void; cancel: () => void } {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let pendingSince: number | null = null;
  const run = () => {
    timer = null;
    pendingSince = null;
    fn();
  };
  return {
    schedule() {
      const now = Date.now();
      if (pendingSince === null) pendingSince = now;
      if (timer) clearTimeout(timer);
      timer = setTimeout(run, Math.max(0, Math.min(waitMs, pendingSince + maxWaitMs - now)));
    },
    cancel() {
      if (timer) clearTimeout(timer);
      timer = null;
      pendingSince = null;
    }
  };
}
