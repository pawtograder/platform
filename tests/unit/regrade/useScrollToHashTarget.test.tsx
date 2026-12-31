/**
 * #985: `useScrollToHashTarget` must respond not only on initial mount, but also on same-page
 * `hashchange`, Back/Forward history navigation, and repeat clicks on an in-page View link when
 * `window.location.hash` already matches the target.
 */
import React, { useRef } from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { ChakraProvider, defaultSystem } from "@chakra-ui/react";
import type { RegradeRequest } from "@/utils/supabase/DatabaseTypes";
import { useScrollToHashTarget } from "@/hooks/useScrollToHashTarget";
import { requestHashTargetScroll } from "@/lib/scrollToHashTarget";

let mockPathname = "/course/7/assignments/42/submissions/99/files";
let mockSearch = "";
jest.mock("next/navigation", () => ({
  usePathname: () => mockPathname,
  useSearchParams: () => new URLSearchParams(mockSearch)
}));

let mockRepoMode = "repo";
let mockRequests: RegradeRequest[] = [];
jest.mock("@/hooks/useAssignment", () => ({
  useAssignmentController: () => ({ assignment: { repo_mode: mockRepoMode } }),
  useRegradeRequestsBySubmission: () => mockRequests,
  useRubricCheck: () => ({ id: 3, rubric_id: 1, rubric_criteria_id: 300, name: "Style" }),
  useRubricCriteria: () => ({ id: 300, rubric_id: 1, rubric_part_id: 30 }),
  useReviewAssignmentRubricParts: () => []
}));

jest.mock("@/hooks/useSubmissionReview", () => ({
  useActiveReviewAssignmentId: () => undefined,
  useActiveReviewAssignment: () => undefined
}));

jest.mock("@/hooks/useOrphanedRegradeRequest", () => ({
  useIsOrphanedRegradeRequest: () => false,
  useRegradeRequestCheckName: () => "Style",
  useRegradeRequestRubricCheck: () => ({ id: 3, rubric_id: 1, rubric_criteria_id: 300, name: "Style" })
}));

jest.mock("@/components/ui/regrade-request-wrapper", () => ({
  __esModule: true,
  default: ({ children }: { children: React.ReactNode }) => <div>{children}</div>
}));

import SubmissionRegradeRequestsPanel from "@/components/regrade-requests/SubmissionRegradeRequestsPanel";

function HashTarget({ id, onScroll, getTop = () => 300 }: { id: string; onScroll: jest.Mock; getTop?: () => number }) {
  const ref = useRef<HTMLDivElement>(null);
  useScrollToHashTarget(id, ref);

  return (
    <div
      id={id}
      data-testid={id}
      ref={(node) => {
        (ref as React.MutableRefObject<HTMLDivElement | null>).current = node;
        if (node) {
          node.scrollIntoView = onScroll;
          node.getBoundingClientRect = () => ({ top: getTop() }) as DOMRect;
        }
      }}
    />
  );
}

function makeRequest(overrides: Partial<RegradeRequest> = {}): RegradeRequest {
  return {
    id: 555,
    class_id: 7,
    assignment_id: 42,
    submission_id: 99,
    status: "opened",
    rubric_check_id: 3,
    resolution_reason: null,
    initial_points: 1,
    resolved_points: null,
    closed_points: null,
    created_at: "2026-12-01T00:00:00Z",
    last_updated_at: "2026-12-02T00:00:00Z",
    ...overrides
  } as RegradeRequest;
}

describe("useScrollToHashTarget", () => {
  beforeEach(() => {
    jest.useFakeTimers();
    mockPathname = "/course/7/assignments/42/submissions/99/files";
    mockSearch = "";
    mockRepoMode = "repo";
    mockRequests = [makeRequest()];
    window.history.replaceState(null, "", mockPathname);
  });

  afterEach(() => {
    jest.useRealTimers();
    window.history.replaceState(null, "", "/");
  });

  it("scrolls an already-mounted target on same-page hashchange and settles across layout shifts", () => {
    const onScroll = jest.fn();
    let top = 300;
    render(<HashTarget id="regrade-request-555" onScroll={onScroll} getTop={() => top} />);

    // Mounted with an empty hash: no scroll yet.
    expect(onScroll).not.toHaveBeenCalled();

    // Same-page hash navigation triggers the scroll.
    window.history.replaceState(null, "", `${mockPathname}#regrade-request-555`);
    window.dispatchEvent(new HashChangeEvent("hashchange"));
    expect(onScroll).toHaveBeenCalledTimes(1);
    expect(onScroll).toHaveBeenCalledWith({ behavior: "auto", block: "center" });

    // Late layout shift during settle window re-centers it.
    top = 650;
    jest.advanceTimersByTime(100);
    expect(onScroll).toHaveBeenCalledTimes(2);
  });

  it("handles Back/Forward history navigation between two mounted targets and cancels the prior scroll cleanly", () => {
    const onScrollA = jest.fn();
    const onScrollB = jest.fn();
    let topA = 200;
    render(
      <>
        <HashTarget id="regrade-request-1" onScroll={onScrollA} getTop={() => topA} />
        <HashTarget id="regrade-request-2" onScroll={onScrollB} />
      </>
    );

    // Navigate to #1 then #2 via history entries.
    window.location.hash = "#regrade-request-1";
    act(() => {
      jest.runOnlyPendingTimers();
    });
    expect(onScrollA).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(1);

    window.location.hash = "#regrade-request-2";
    act(() => {
      jest.runOnlyPendingTimers();
    });
    expect(onScrollB).toHaveBeenCalledTimes(1);
    // Prior timer for #1 was cancelled; only #2 has an active settle timer.
    expect(jest.getTimerCount()).toBe(1);
    topA = 800;
    jest.advanceTimersByTime(200);
    expect(onScrollA).toHaveBeenCalledTimes(1);

    // Browser Back returns to #1 and cancels #2's settle timer.
    window.history.back();
    act(() => {
      jest.runOnlyPendingTimers();
    });
    expect(window.location.hash).toBe("#regrade-request-1");
    expect(onScrollA).toHaveBeenCalledTimes(2);
    expect(jest.getTimerCount()).toBe(1);

    // Browser Forward returns to #2.
    window.history.forward();
    act(() => {
      jest.runOnlyPendingTimers();
    });
    expect(window.location.hash).toBe("#regrade-request-2");
    expect(onScrollB).toHaveBeenCalledTimes(2);
    expect(jest.getTimerCount()).toBe(1);
  });

  it("re-scrolls on repeat requestHashTargetScroll when the hash already matches, cancelling prior runs", () => {
    const onScroll = jest.fn();
    window.history.replaceState(null, "", `${mockPathname}#regrade-request-555`);
    render(<HashTarget id="regrade-request-555" onScroll={onScroll} />);
    expect(onScroll).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(1);

    // User scrolls away, stopping the initial settle loop.
    window.dispatchEvent(new Event("wheel"));
    expect(jest.getTimerCount()).toBe(0);

    // Repeat request for the same already-active hash scrolls again.
    requestHashTargetScroll("regrade-request-555");
    expect(onScroll).toHaveBeenCalledTimes(2);
    expect(jest.getTimerCount()).toBe(1);

    // Another immediate repeat cancels the previous run cleanly instead of stacking timers.
    requestHashTargetScroll("regrade-request-555");
    expect(onScroll).toHaveBeenCalledTimes(3);
    expect(jest.getTimerCount()).toBe(1);

    // Requests for another target are ignored.
    requestHashTargetScroll("regrade-request-999");
    expect(onScroll).toHaveBeenCalledTimes(3);
  });

  it("cleans up listeners on unmount", () => {
    const onScroll = jest.fn();
    const { unmount } = render(<HashTarget id="regrade-request-555" onScroll={onScroll} />);
    unmount();

    window.history.replaceState(null, "", `${mockPathname}#regrade-request-555`);
    window.dispatchEvent(new HashChangeEvent("hashchange"));
    requestHashTargetScroll("regrade-request-555");

    expect(onScroll).not.toHaveBeenCalled();
    expect(jest.getTimerCount()).toBe(0);
  });

  it("scrolls an already-mounted rubric target on first and repeat clicks of SubmissionRegradeRequestsPanel View", () => {
    const onScroll = jest.fn();
    render(
      <ChakraProvider value={defaultSystem}>
        <SubmissionRegradeRequestsPanel submissionId={99} />
        <HashTarget id="regrade-request-555" onScroll={onScroll} />
      </ChakraProvider>
    );

    expect(onScroll).not.toHaveBeenCalled();

    const viewLink = screen.getByRole("link", { name: "View" });

    // First click from empty hash sets window.location.hash and triggers hashchange.
    fireEvent.click(viewLink);
    expect(window.location.hash).toBe("#regrade-request-555");
    act(() => {
      jest.runOnlyPendingTimers();
    });
    expect(onScroll).toHaveBeenCalledTimes(1);

    // User scrolls away, ending the settle loop.
    window.dispatchEvent(new Event("wheel"));
    expect(jest.getTimerCount()).toBe(0);

    // Repeat click while hash already matches re-scrolls the target into view.
    fireEvent.click(viewLink);
    expect(onScroll).toHaveBeenCalledTimes(2);
  });

  it("scrolls in-page on /survey for a survey-linked no-submission assignment without leaving /survey", () => {
    mockRepoMode = "no_submission";
    mockPathname = "/course/7/assignments/42/submissions/99/survey";
    window.history.replaceState(null, "", mockPathname);
    const onScroll = jest.fn();

    render(
      <ChakraProvider value={defaultSystem}>
        <SubmissionRegradeRequestsPanel submissionId={99} />
        <HashTarget id="regrade-request-555" onScroll={onScroll} />
      </ChakraProvider>
    );

    const viewLink = screen.getByRole("link", { name: "View" });
    expect(viewLink).toHaveAttribute("href", "/course/7/assignments/42/submissions/99/survey#regrade-request-555");

    fireEvent.click(viewLink);
    expect(window.location.pathname).toBe("/course/7/assignments/42/submissions/99/survey");
    expect(window.location.hash).toBe("#regrade-request-555");
    act(() => {
      jest.runOnlyPendingTimers();
    });
    expect(onScroll).toHaveBeenCalledTimes(1);

    // Repeat click while staying on /survey with the same hash re-scrolls.
    window.dispatchEvent(new Event("wheel"));
    fireEvent.click(viewLink);
    expect(onScroll).toHaveBeenCalledTimes(2);
  });

  it("scrolls only the canonical first element when duplicate elements share the same targetId", () => {
    const onScrollFirst = jest.fn();
    const onScrollDuplicate = jest.fn();
    window.history.replaceState(null, "", `${mockPathname}#regrade-request-555`);

    render(
      <>
        <HashTarget id="regrade-request-555" onScroll={onScrollFirst} getTop={() => 200} />
        <HashTarget id="regrade-request-555" onScroll={onScrollDuplicate} getTop={() => 900} />
      </>
    );

    // Only the canonical (first connected) element scrolls and owns the settle timer.
    expect(onScrollFirst).toHaveBeenCalledTimes(1);
    expect(onScrollDuplicate).not.toHaveBeenCalled();
    expect(jest.getTimerCount()).toBe(1);

    // Advancing through the settle window never triggers a competing scroll on the duplicate.
    jest.advanceTimersByTime(1500);
    expect(onScrollFirst).toHaveBeenCalledTimes(1);
    expect(onScrollDuplicate).not.toHaveBeenCalled();
    expect(jest.getTimerCount()).toBe(0);

    // Repeat scroll requests and hashchange still only scroll the canonical first element.
    requestHashTargetScroll("regrade-request-555");
    expect(onScrollFirst).toHaveBeenCalledTimes(2);
    expect(onScrollDuplicate).not.toHaveBeenCalled();
    expect(jest.getTimerCount()).toBe(1);

    window.dispatchEvent(new HashChangeEvent("hashchange"));
    expect(onScrollFirst).toHaveBeenCalledTimes(3);
    expect(onScrollDuplicate).not.toHaveBeenCalled();
    expect(jest.getTimerCount()).toBe(1);
  });
});
