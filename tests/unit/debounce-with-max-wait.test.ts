/**
 * @jest-environment node
 */
import { debounceWithMaxWait } from "@/lib/debounceWithMaxWait";

// Review on #809, item 11: the gradebook header's release summary refresh must not be held off
// forever by a steady stream of recalc-state changes.
describe("debounceWithMaxWait", () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it("runs once after the last call when calls stop", () => {
    const fn = jest.fn();
    const d = debounceWithMaxWait(fn, 3000, 15000);
    d.schedule();
    jest.advanceTimersByTime(2000);
    d.schedule();
    jest.advanceTimersByTime(2999);
    expect(fn).not.toHaveBeenCalled();
    jest.advanceTimersByTime(1);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("still runs every maxWait while calls keep arriving faster than wait", () => {
    const fn = jest.fn();
    const d = debounceWithMaxWait(fn, 3000, 15000);
    // A call every 500 ms for 40 s: a plain 3 s trailing debounce would never fire.
    for (let t = 0; t < 40000; t += 500) {
      d.schedule();
      jest.advanceTimersByTime(500);
    }
    expect(fn.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(fn.mock.calls.length).toBeLessThanOrEqual(3);
  });

  it("cancel drops the pending run", () => {
    const fn = jest.fn();
    const d = debounceWithMaxWait(fn, 3000, 15000);
    d.schedule();
    d.cancel();
    jest.advanceTimersByTime(20000);
    expect(fn).not.toHaveBeenCalled();
  });
});
