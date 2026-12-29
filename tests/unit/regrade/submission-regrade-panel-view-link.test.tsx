/**
 * #985: the student's View link in SubmissionRegradeRequestsPanel must open the submission's Files
 * tab, the only tab that renders the `#regrade-request-<id>` anchor (in the rubric sidebar).
 */
import React from "react";
import { render, screen } from "@testing-library/react";
import { ChakraProvider, defaultSystem } from "@chakra-ui/react";
import type { RegradeRequest } from "@/utils/supabase/DatabaseTypes";
import { regradeRequestFilesHref, regradeRequestHrefFromSubmissionView } from "@/lib/regradeRequestLinks";

let mockPathname = "/course/7/assignments/42/submissions/99/grade";
jest.mock("next/navigation", () => ({
  usePathname: () => mockPathname
}));

let mockRequests: RegradeRequest[] = [];
jest.mock("@/hooks/useAssignment", () => ({
  useRegradeRequestsBySubmission: () => mockRequests,
  useRubricCheck: () => undefined
}));

let mockOrphaned = false;
jest.mock("@/hooks/useOrphanedRegradeRequest", () => ({
  useIsOrphanedRegradeRequest: () => mockOrphaned,
  useRegradeRequestCheckName: () => "Style"
}));

jest.mock("@/components/ui/regrade-request-wrapper", () => ({
  __esModule: true,
  default: ({ children }: { children: React.ReactNode }) => <div>{children}</div>
}));

const mockUseScrollToHashTarget = jest.fn();
jest.mock("@/hooks/useScrollToHashTarget", () => ({
  useScrollToHashTarget: (...args: unknown[]) => mockUseScrollToHashTarget(...args)
}));

import SubmissionRegradeRequestsPanel from "@/components/regrade-requests/SubmissionRegradeRequestsPanel";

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

function renderPanel() {
  return render(
    <ChakraProvider value={defaultSystem}>
      <SubmissionRegradeRequestsPanel submissionId={99} />
    </ChakraProvider>
  );
}

describe("SubmissionRegradeRequestsPanel View link", () => {
  beforeEach(() => {
    mockPathname = "/course/7/assignments/42/submissions/99/grade";
    mockRequests = [makeRequest()];
    mockOrphaned = false;
    mockUseScrollToHashTarget.mockClear();
  });

  it("links from the Grade tab to the Files tab anchor, not a bare hash", () => {
    renderPanel();
    expect(screen.getByRole("link", { name: "View" })).toHaveAttribute(
      "href",
      "/course/7/assignments/42/submissions/99/files#regrade-request-555"
    );
  });

  it("keeps staff in the grading route tree", () => {
    mockPathname = "/course/7/grade/assignments/42/submissions/99/results";
    renderPanel();
    expect(screen.getByRole("link", { name: "View" })).toHaveAttribute(
      "href",
      "/course/7/grade/assignments/42/submissions/99/files#regrade-request-555"
    );
  });

  it("gives an orphaned request its own anchor and a deep-link scroll", () => {
    mockOrphaned = true;
    const { container } = renderPanel();
    expect(container.querySelector("#regrade-request-555")).not.toBeNull();
    expect(mockUseScrollToHashTarget).toHaveBeenCalledWith(
      "regrade-request-555",
      expect.objectContaining({ current: expect.anything() })
    );
  });
});

describe("regrade request link helpers", () => {
  const target = { courseId: 7, assignmentId: 42, submissionId: 99, regradeRequestId: 555 };

  it("builds the canonical Files deep link", () => {
    expect(regradeRequestFilesHref(target)).toBe("/course/7/assignments/42/submissions/99/files#regrade-request-555");
  });

  it("falls back to the canonical link outside this submission's views", () => {
    expect(regradeRequestHrefFromSubmissionView("/course/7/regrade-requests", target)).toBe(
      regradeRequestFilesHref(target)
    );
    expect(regradeRequestHrefFromSubmissionView(null, target)).toBe(regradeRequestFilesHref(target));
    // A different submission whose id shares a prefix must not match.
    expect(regradeRequestHrefFromSubmissionView("/course/7/assignments/42/submissions/990/files", target)).toBe(
      regradeRequestFilesHref(target)
    );
  });

  it("rewrites the bare submission root, whose redirect would drop the hash", () => {
    expect(regradeRequestHrefFromSubmissionView("/course/7/assignments/42/submissions/99", target)).toBe(
      regradeRequestFilesHref(target)
    );
  });
});
