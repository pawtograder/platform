import { act, renderHook } from "@testing-library/react";

// A background tab stops renewing its realtime lease after about ten minutes, so the queue tables
// stop getting broadcasts there. useQueueHealth catches them up while the tab is hidden, so the
// red-queue alert still fires from a background tab (Boris's repro on #1301).

type FakeTable = { readyPromise: Promise<void>; catchUpSinceWatermark: jest.Mock; refetchAll: jest.Mock };
const fakeTable = (): FakeTable => ({
  readyPromise: Promise.resolve(),
  catchUpSinceWatermark: jest.fn(() => Promise.resolve()),
  refetchAll: jest.fn(() => Promise.resolve())
});
const mockController = {
  helpQueues: fakeTable(),
  helpRequests: fakeTable(),
  helpQueueAssignments: fakeTable()
};

jest.mock("@/hooks/useOfficeHoursRealtime", () => ({
  useOfficeHoursController: () => mockController,
  useHelpQueues: () => [],
  useHelpRequests: () => [],
  useHelpQueueAssignments: () => []
}));
jest.mock("@/hooks/useCourseController", () => ({
  useCourse: () => ({ office_hours_health_thresholds: null })
}));

// Imported after the mocks.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { HIDDEN_CATCH_UP_MS, useQueueHealth } = require("@/hooks/useQueueHealth");

let visibility: DocumentVisibilityState = "visible";
beforeAll(() => {
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visibility });
});

beforeEach(() => {
  jest.useFakeTimers();
  visibility = "visible";
  for (const table of Object.values(mockController)) table.catchUpSinceWatermark.mockClear();
});

afterEach(() => {
  jest.useRealTimers();
});

const catchUps = () => Object.values(mockController).map((t) => t.catchUpSinceWatermark.mock.calls.length);

async function mountLoaded(enabled = true) {
  const hook = renderHook(() => useQueueHealth(enabled));
  // Let the three readyPromises settle so the hook marks the tables loaded.
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
  return hook;
}

it("catches every queue table up while the tab is hidden", async () => {
  await mountLoaded();
  visibility = "hidden";
  await act(async () => {
    jest.advanceTimersByTime(HIDDEN_CATCH_UP_MS);
  });
  expect(catchUps()).toEqual([1, 1, 1]);
  await act(async () => {
    jest.advanceTimersByTime(HIDDEN_CATCH_UP_MS);
  });
  expect(catchUps()).toEqual([2, 2, 2]);
});

it("makes no extra calls while the tab is visible", async () => {
  await mountLoaded();
  await act(async () => {
    jest.advanceTimersByTime(HIDDEN_CATCH_UP_MS * 4);
  });
  expect(catchUps()).toEqual([0, 0, 0]);
});

it("doesn't start a catch-up while the last one is still running", async () => {
  let finish: () => void = () => {};
  mockController.helpRequests.catchUpSinceWatermark.mockImplementationOnce(
    () => new Promise<void>((resolve) => (finish = resolve))
  );
  await mountLoaded();
  visibility = "hidden";
  await act(async () => {
    jest.advanceTimersByTime(HIDDEN_CATCH_UP_MS);
  });
  await act(async () => {
    jest.advanceTimersByTime(HIDDEN_CATCH_UP_MS);
  });
  expect(catchUps()).toEqual([1, 1, 1]);
  await act(async () => {
    finish();
    await Promise.resolve();
    await Promise.resolve();
  });
  await act(async () => {
    jest.advanceTimersByTime(HIDDEN_CATCH_UP_MS);
  });
  expect(catchUps()).toEqual([2, 2, 2]);
});

it("does nothing when disabled, and stops on unmount", async () => {
  await mountLoaded(false);
  visibility = "hidden";
  await act(async () => {
    jest.advanceTimersByTime(HIDDEN_CATCH_UP_MS * 2);
  });
  expect(catchUps()).toEqual([0, 0, 0]);

  const { unmount } = await mountLoaded(true);
  unmount();
  await act(async () => {
    jest.advanceTimersByTime(HIDDEN_CATCH_UP_MS * 2);
  });
  expect(catchUps()).toEqual([0, 0, 0]);
});
