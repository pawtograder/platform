/**
 * @jest-environment jsdom
 */
import { act, renderHook } from "@testing-library/react";
import type { HelpRequestFileReference } from "@/utils/supabase/DatabaseTypes";

const mockRefreshFileReferences = jest.fn().mockResolvedValue(undefined);
let listListeners: Array<(data: HelpRequestFileReference[]) => void> = [];
let currentFileRefs: HelpRequestFileReference[] = [];
let leaseCallbacks: Map<number, Set<() => void>> = new Map();

const mockController = {
  isReady: true,
  helpRequestFileReferences: {
    list: (cb: (data: HelpRequestFileReference[]) => void) => {
      listListeners.push(cb);
      return {
        data: currentFileRefs,
        unsubscribe: () => {
          listListeners = listListeners.filter((listener) => listener !== cb);
        }
      };
    }
  },
  officeHoursRealTimeController: {
    subscribeToHelpRequestChannelLease: (helpRequestId: number, cb: () => void) => {
      let set = leaseCallbacks.get(helpRequestId);
      if (!set) {
        set = new Set();
        leaseCallbacks.set(helpRequestId, set);
      }
      set.add(cb);
      return () => {
        leaseCallbacks.get(helpRequestId)?.delete(cb);
      };
    }
  },
  refreshFileReferencesForHelpRequest: (...args: unknown[]) => mockRefreshFileReferences(...args)
};

jest.mock("@/hooks/useOfficeHoursRealtime", () => ({
  useOfficeHoursController: () => mockController
}));

import { useHelpRequestFileReferences } from "@/hooks/useHelpRequestFileReferences";

describe("useHelpRequestFileReferences (#1491)", () => {
  beforeEach(() => {
    listListeners = [];
    currentFileRefs = [];
    leaseCallbacks = new Map();
    mockRefreshFileReferences.mockClear();
  });

  it("refreshes file references for the requested helpRequestId, re-reconciles on delayed lease activation, and updates when rows arrive", () => {
    const existingRef = {
      id: 1,
      class_id: 10,
      help_request_id: 100,
      assignment_id: 5,
      submission_id: 20,
      submission_file_id: 200,
      line_number: 4,
      created_at: "2026-12-20T00:00:00Z"
    } as HelpRequestFileReference;
    currentFileRefs = [existingRef];

    const { result, rerender } = renderHook(({ id }: { id?: number }) => useHelpRequestFileReferences(id), {
      initialProps: { id: 200 as number | undefined }
    });

    expect(mockRefreshFileReferences).toHaveBeenCalledTimes(1);
    expect(mockRefreshFileReferences).toHaveBeenCalledWith(200);
    expect(result.current.fileReferences).toEqual([]);

    // Delayed lease activation while request 200 is open triggers a follow-up reconciliation.
    act(() => {
      for (const cb of leaseCallbacks.get(200) ?? []) {
        cb();
      }
    });
    expect(mockRefreshFileReferences).toHaveBeenCalledTimes(2);
    expect(mockRefreshFileReferences).toHaveBeenLastCalledWith(200, { forceFollowUp: true });

    const newRef = {
      ...existingRef,
      id: 2,
      help_request_id: 200,
      line_number: 42
    } as HelpRequestFileReference;

    act(() => {
      currentFileRefs = [existingRef, newRef];
      for (const listener of listListeners) {
        listener(currentFileRefs);
      }
    });

    expect(result.current.fileReferences).toEqual([newRef]);

    // Switching to another request triggers a refresh for the new request ID.
    rerender({ id: 300 });
    expect(mockRefreshFileReferences).toHaveBeenCalledTimes(3);
    expect(mockRefreshFileReferences).toHaveBeenLastCalledWith(300);
  });

  it("does not trigger a per-request refresh when helpRequestId is omitted", () => {
    renderHook(() => useHelpRequestFileReferences(undefined));
    expect(mockRefreshFileReferences).not.toHaveBeenCalled();
  });
});
