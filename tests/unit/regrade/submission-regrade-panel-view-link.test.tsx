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
    mockSearch = "";
    mockRepoMode = "repo";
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

  it("keeps the current query string so the active review and file survive the jump", () => {
    mockSearch = "review_assignment_id=12&file_id=34";
    renderPanel();
    expect(screen.getByRole("link", { name: "View" })).toHaveAttribute(
      "href",
      "/course/7/assignments/42/submissions/99/files?review_assignment_id=12&file_id=34#regrade-request-555"
    );
  });

  it("stays on /grade for a no-submission assignment, whose rubric renders there", () => {
    mockRepoMode = "no_submission";
    mockSearch = "review_assignment_id=12";
    renderPanel();
    expect(screen.getByRole("link", { name: "View" })).toHaveAttribute(
      "href",
      "/course/7/assignments/42/submissions/99/grade?review_assignment_id=12#regrade-request-555"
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

  it("preserves query parameters only on the same submission", () => {
    const searchParams = new URLSearchParams("review_assignment_id=12&file_id=34");
    expect(
      regradeRequestHrefFromSubmissionView("/course/7/grade/assignments/42/submissions/99/results", target, {
        searchParams
      })
    ).toBe(
      "/course/7/grade/assignments/42/submissions/99/files?review_assignment_id=12&file_id=34#regrade-request-555"
    );
    // Another page's query string means nothing on the submission.
    expect(regradeRequestHrefFromSubmissionView("/course/7/regrade-requests", target, { searchParams })).toBe(
      regradeRequestFilesHref(target)
    );
    // An empty query string adds no stray "?".
    expect(
      regradeRequestHrefFromSubmissionView("/course/7/assignments/42/submissions/99/grade", target, {
        searchParams: new URLSearchParams()
      })
    ).toBe("/course/7/assignments/42/submissions/99/files#regrade-request-555");
  });

  describe("no-submission assignments", () => {
    const opts = { isNoSubmissionAssignment: true };

    it("links in-page on the page that already renders the standalone rubric", () => {
      expect(
        regradeRequestHrefFromSubmissionView("/course/7/assignments/42/submissions/99/grade", target, {
          ...opts,
          searchParams: new URLSearchParams("review_assignment_id=12")
        })
      ).toBe("/course/7/assignments/42/submissions/99/grade?review_assignment_id=12#regrade-request-555");
      // Staff grading route: no /grade page exists, but every sub-route renders the rubric.
      expect(
        regradeRequestHrefFromSubmissionView("/course/7/grade/assignments/42/submissions/99/results", target, opts)
      ).toBe("/course/7/grade/assignments/42/submissions/99/results#regrade-request-555");
    });

    it("goes to /grade from the submission root or the Survey tab", () => {
      expect(regradeRequestHrefFromSubmissionView("/course/7/assignments/42/submissions/99", target, opts)).toBe(
        "/course/7/assignments/42/submissions/99/grade#regrade-request-555"
      );
      expect(regradeRequestHrefFromSubmissionView("/course/7/assignments/42/submissions/99/survey", target, opts)).toBe(
        "/course/7/assignments/42/submissions/99/grade#regrade-request-555"
      );
    });

    it("uses /files on the staff grading route root, which has no /grade page", () => {
      expect(regradeRequestHrefFromSubmissionView("/course/7/grade/assignments/42/submissions/99", target, opts)).toBe(
        "/course/7/grade/assignments/42/submissions/99/files#regrade-request-555"
      );
    });

    it("falls back to the canonical Files link outside the submission, which the redirect now forwards", () => {
      expect(regradeRequestHrefFromSubmissionView("/course/7/regrade-requests", target, opts)).toBe(
        regradeRequestFilesHref(target)
      );
    });
  });
});
