/**
 * #985: deep links to `#regrade-request-<id>` must land on the request even though the rubric
 * sidebar renders it only after submission data loads, and other content keeps loading after that.
 */
import { scrollToHashTargetWhenReady } from "@/lib/scrollToHashTarget";

const TARGET = "regrade-request-12";

function addTarget(top: () => number) {
  const el = document.createElement("div");
  el.id = TARGET;
  el.scrollIntoView = jest.fn();
  el.getBoundingClientRect = () => ({ top: top() }) as DOMRect;
  document.body.appendChild(el);
  return el;
}

describe("scrollToHashTargetWhenReady", () => {
  beforeEach(() => {
    jest.useFakeTimers();
    document.body.innerHTML = "";
    window.history.replaceState(null, "", `/files#${TARGET}`);
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  it("does nothing when the hash names another target", () => {
    window.history.replaceState(null, "", "/files#regrade-request-13");
    const el = addTarget(() => 0);
    const stop = scrollToHashTargetWhenReady(TARGET);
    jest.advanceTimersByTime(5000);
    expect(el.scrollIntoView).not.toHaveBeenCalled();
    stop();
  });

  it("waits for a target that renders after mount (cold load)", () => {
    const stop = scrollToHashTargetWhenReady(TARGET, undefined, { pollMs: 100 });
    jest.advanceTimersByTime(1000);
    const el = addTarget(() => 300);
    jest.advanceTimersByTime(100);
    expect(el.scrollIntoView).toHaveBeenCalledTimes(1);
    expect(el.scrollIntoView).toHaveBeenCalledWith({ behavior: "auto", block: "center" });
    stop();
  });

  it("re-centers when late content shifts the target, then stops after settling", () => {
    let top = 300;
    const el = addTarget(() => top);
    scrollToHashTargetWhenReady(TARGET, undefined, { pollMs: 100, settleMs: 1000 });
    expect(el.scrollIntoView).toHaveBeenCalledTimes(1);

    jest.advanceTimersByTime(300);
    expect(el.scrollIntoView).toHaveBeenCalledTimes(1);

    top = 700; // content above the target finished loading
    jest.advanceTimersByTime(100);
    expect(el.scrollIntoView).toHaveBeenCalledTimes(2);

    jest.advanceTimersByTime(1000);
    top = 900; // after the settle window the page is the user's again
    jest.advanceTimersByTime(1000);
    expect(el.scrollIntoView).toHaveBeenCalledTimes(2);
  });

  it("stops once the user scrolls", () => {
    let top = 300;
    const el = addTarget(() => top);
    scrollToHashTargetWhenReady(TARGET, undefined, { pollMs: 100, settleMs: 5000 });
    expect(el.scrollIntoView).toHaveBeenCalledTimes(1);
    window.dispatchEvent(new Event("wheel"));
    top = 800;
    jest.advanceTimersByTime(1000);
    expect(el.scrollIntoView).toHaveBeenCalledTimes(1);
  });

  it("stops polling after the settle window when a scrolled target unmounts", () => {
    const el = addTarget(() => 300);
    const getElement = jest.fn(() => document.getElementById(TARGET));
    scrollToHashTargetWhenReady(TARGET, getElement, { pollMs: 100, settleMs: 1000 });
    expect(el.scrollIntoView).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(1);

    el.remove(); // e.g. the rubric re-renders or the user switches reviews
    jest.advanceTimersByTime(1000);
    expect(jest.getTimerCount()).toBe(0);

    const callsAfterStop = getElement.mock.calls.length;
    jest.advanceTimersByTime(5000);
    expect(getElement).toHaveBeenCalledTimes(callsAfterStop);
  });

  it("gives up when the target never renders", () => {
    const stop = scrollToHashTargetWhenReady(TARGET, undefined, { pollMs: 100, waitMs: 500 });
    jest.advanceTimersByTime(600);
    const el = addTarget(() => 0);
    jest.advanceTimersByTime(1000);
    expect(el.scrollIntoView).not.toHaveBeenCalled();
    stop();
  });

  it("cancels pending work on cleanup", () => {
    const stop = scrollToHashTargetWhenReady(TARGET, undefined, { pollMs: 100 });
    stop();
    const el = addTarget(() => 0);
    jest.advanceTimersByTime(1000);
    expect(el.scrollIntoView).not.toHaveBeenCalled();
  });
});
