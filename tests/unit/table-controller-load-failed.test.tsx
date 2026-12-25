/**
 * useTableControllerLoadFailed (#1537 review L1): a TableController whose initial load fails never
 * becomes ready, so a page waiting on it needs to know the load failed to stop showing a loading
 * state.
 */
import { renderHook, waitFor } from "@testing-library/react";
import { useTableControllerLoadFailed } from "@/lib/TableController";

jest.mock("@sentry/nextjs", () => ({ captureException: jest.fn(), addBreadcrumb: jest.fn() }));

describe("useTableControllerLoadFailed", () => {
  it("reports a failed initial load", async () => {
    const controller = { readyPromise: Promise.reject(new Error("fetch failed")) };
    const { result } = renderHook(() => useTableControllerLoadFailed(controller));
    await waitFor(() => expect(result.current).toBe(true));
  });

  it("stays false for a load that succeeds or is still running", async () => {
    let resolveLoad: () => void = () => {};
    const pending = { readyPromise: new Promise<void>((resolve) => (resolveLoad = resolve)) };
    const { result } = renderHook(() => useTableControllerLoadFailed(pending));
    expect(result.current).toBe(false);
    resolveLoad();
    await pending.readyPromise;
    expect(result.current).toBe(false);
  });

  it("is false without a controller", () => {
    const { result } = renderHook(() => useTableControllerLoadFailed(undefined));
    expect(result.current).toBe(false);
  });

  it("resets when the controller changes", async () => {
    const failed = { readyPromise: Promise.reject(new Error("fetch failed")) };
    const ok = { readyPromise: Promise.resolve() };
    const { result, rerender } = renderHook(({ c }) => useTableControllerLoadFailed(c), {
      initialProps: { c: failed as { readyPromise: Promise<void> } }
    });
    await waitFor(() => expect(result.current).toBe(true));
    rerender({ c: ok });
    expect(result.current).toBe(false);
  });
});
