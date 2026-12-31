/**
 * #985: the View link in SubmissionRegradeRequestsPanel must reach the `#regrade-request-<id>`
 * anchor in the rubric sidebar, which every tab but Grade renders. From Grade it opens Files; on
 * the other tabs it stays in-page.
 */
import React from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { ChakraProvider, defaultSystem } from "@chakra-ui/react";
import type { RegradeRequest } from "@/utils/supabase/DatabaseTypes";
import {
  isRegradeRequestOutsideReviewAssignment,
  parseRegradeRequestIdFromHash,
  regradeRequestFilesHref,
  regradeRequestHrefFromSubmissionView
} from "@/lib/regradeRequestLinks";
import { HASH_TARGET_SCROLL_EVENT } from "@/lib/scrollToHashTarget";

let mockPathname = "/course/7/assignments/42/submissions/99/grade";
let mockSearch = "";
jest.mock("next/navigation", () => ({
  usePathname: () => mockPathname,
  useSearchParams: () => new URLSearchParams(mockSearch)
}));

let mockRepoMode = "repo";
let mockRequests: RegradeRequest[] = [];
// Check 3 sits in part 30 of rubric 1; check 4 in part 40 of rubric 1; check 5 in part 50 of rubric 2.
const mockChecks: Record<number, { id: number; rubric_id: number; rubric_criteria_id: number }> = {
  3: { id: 3, rubric_id: 1, rubric_criteria_id: 300 },
  4: { id: 4, rubric_id: 1, rubric_criteria_id: 400 },
  5: { id: 5, rubric_id: 2, rubric_criteria_id: 500 }
};
const mockCriteria: Record<number, { id: number; rubric_id: number; rubric_part_id: number }> = {
  300: { id: 300, rubric_id: 1, rubric_part_id: 30 },
  400: { id: 400, rubric_id: 1, rubric_part_id: 40 },
  500: { id: 500, rubric_id: 2, rubric_part_id: 50 }
};
let mockAssignedPartIds: number[] = [];
const mockFileComments: Record<number, { id: number; rubric_check_id: number | null; deleted_at: string | null }> = {
  701: { id: 701, rubric_check_id: 4, deleted_at: null },
  702: { id: 702, rubric_check_id: 3, deleted_at: null }
};
const mockSubmissionComments: Record<
  number,
  { id: number; rubric_check_id: number | null; deleted_at: string | null }
> = {
  801: { id: 801, rubric_check_id: 4, deleted_at: null }
};
const mockArtifactComments: Record<number, { id: number; rubric_check_id: number | null; deleted_at: string | null }> =
  {
    901: { id: 901, rubric_check_id: 4, deleted_at: null }
  };
jest.mock("@/hooks/useAssignment", () => ({
  useAssignmentController: () => ({ assignment: { repo_mode: mockRepoMode } }),
  useRegradeRequestsBySubmission: () => mockRequests,
  useRubricCheck: (id: number | null | undefined) => (id == null ? undefined : mockChecks[id]),
  useRubricCriteria: (id: number | null | undefined) => (id == null ? undefined : mockCriteria[id]),
  useReviewAssignmentRubricParts: (id: number | undefined) =>
    id === undefined ? [] : mockAssignedPartIds.map((rubric_part_id) => ({ review_assignment_id: id, rubric_part_id }))
}));

jest.mock("@/hooks/useSubmission", () => ({
  useSubmissionFileComment: (id: number | null | undefined) => (id == null ? undefined : mockFileComments[id]),
  useSubmissionComment: (id: number | null | undefined) => (id == null ? undefined : mockSubmissionComments[id]),
  useSubmissionArtifactComment: (id: number | null | undefined) => (id == null ? undefined : mockArtifactComments[id])
}));

let mockReviewAssignment:
  | { id: number; rubric_id: number; submission_review_id: number; completed_at: null }
  | undefined;
jest.mock("@/hooks/useSubmissionReview", () => ({
  useActiveReviewAssignmentId: () => mockReviewAssignment?.id,
  useActiveReviewAssignment: () => mockReviewAssignment
}));

let mockOrphaned = false;
jest.mock("@/hooks/useOrphanedRegradeRequest", () => ({
  ...jest.requireActual("@/hooks/useOrphanedRegradeRequest"),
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
    mockReviewAssignment = undefined;
    mockAssignedPartIds = [];
    mockUseScrollToHashTarget.mockClear();
    window.history.replaceState(null, "", mockPathname);
  });

  afterEach(() => {
    window.history.replaceState(null, "", "/");
  });

  it("links from the Grade tab to the Files tab anchor, not a bare hash", () => {
    renderPanel();
    expect(screen.getByRole("link", { name: "View" })).toHaveAttribute(
      "href",
      "/course/7/assignments/42/submissions/99/files#regrade-request-555"
    );
  });

  it("keeps staff in the grading route tree", () => {
    mockPathname = "/course/7/grade/assignments/42/submissions/99";
    renderPanel();
    expect(screen.getByRole("link", { name: "View" })).toHaveAttribute(
      "href",
      "/course/7/grade/assignments/42/submissions/99/files#regrade-request-555"
    );
  });

  it.each(["results", "checks", "deployments", "survey", "repo-analytics", "files"])(
    "stays on the %s tab, whose rubric sidebar already holds the anchor",
    (tab) => {
      mockPathname = `/course/7/grade/assignments/42/submissions/99/${tab}`;
      mockSearch = "file_id=34";
      renderPanel();
      expect(screen.getByRole("link", { name: "View" })).toHaveAttribute(
        "href",
        `/course/7/grade/assignments/42/submissions/99/${tab}?file_id=34#regrade-request-555`
      );
    }
  );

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

  it("stays on /survey for a survey-linked no-submission assignment, where the rubric renders beside the survey", () => {
    mockRepoMode = "no_submission";
    mockPathname = "/course/7/assignments/42/submissions/99/survey";
    mockSearch = "review_assignment_id=12";
    renderPanel();
    expect(screen.getByRole("link", { name: "View" })).toHaveAttribute(
      "href",
      "/course/7/assignments/42/submissions/99/survey?review_assignment_id=12#regrade-request-555"
    );
  });

  describe("in-page View click behavior", () => {
    it("updates window.location.hash in-page when clicking View on the same tab with a different hash", () => {
      mockPathname = "/course/7/assignments/42/submissions/99/files";
      mockSearch = "file_id=34";
      window.history.replaceState(null, "", `${mockPathname}?${mockSearch}`);
      renderPanel();

      const link = screen.getByRole("link", { name: "View" });
      const event = new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 });
      const notPrevented = link.dispatchEvent(event);

      expect(notPrevented).toBe(false);
      expect(window.location.hash).toBe("#regrade-request-555");
    });

    it("dispatches a re-scroll request when clicking View again while the hash already matches", () => {
      mockPathname = "/course/7/assignments/42/submissions/99/files";
      mockSearch = "file_id=34";
      window.history.replaceState(null, "", `${mockPathname}?${mockSearch}#regrade-request-555`);
      const onScrollRequest = jest.fn();
      window.addEventListener(HASH_TARGET_SCROLL_EVENT, onScrollRequest);
      try {
        renderPanel();
        const link = screen.getByRole("link", { name: "View" });
        const event = new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 });
        const notPrevented = link.dispatchEvent(event);

        expect(notPrevented).toBe(false);
        expect(onScrollRequest).toHaveBeenCalledTimes(1);
        expect((onScrollRequest.mock.calls[0][0] as CustomEvent<string>).detail).toBe("regrade-request-555");
      } finally {
        window.removeEventListener(HASH_TARGET_SCROLL_EVENT, onScrollRequest);
      }
    });

    it("does not intercept modified clicks (e.g. ctrl/meta-click to open in a new tab)", () => {
      mockPathname = "/course/7/assignments/42/submissions/99/files";
      window.history.replaceState(null, "", `${mockPathname}#regrade-request-555`);
      const onScrollRequest = jest.fn();
      window.addEventListener(HASH_TARGET_SCROLL_EVENT, onScrollRequest);
      try {
        renderPanel();
        const link = screen.getByRole("link", { name: "View" });
        fireEvent.click(link, { ctrlKey: true });
        fireEvent.click(link, { metaKey: true });
        expect(onScrollRequest).not.toHaveBeenCalled();
      } finally {
        window.removeEventListener(HASH_TARGET_SCROLL_EVENT, onScrollRequest);
      }
    });

    it("lets navigation proceed normally when View targets a different tab or query string", () => {
      mockPathname = "/course/7/assignments/42/submissions/99/grade";
      window.history.replaceState(null, "", mockPathname);
      const onScrollRequest = jest.fn();
      window.addEventListener(HASH_TARGET_SCROLL_EVENT, onScrollRequest);
      try {
        renderPanel();
        const link = screen.getByRole("link", { name: "View" });
        const event = new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 });
        const notPrevented = link.dispatchEvent(event);

        expect(notPrevented).toBe(true);
        expect(onScrollRequest).not.toHaveBeenCalled();
        expect(window.location.hash).toBe("");
      } finally {
        window.removeEventListener(HASH_TARGET_SCROLL_EVENT, onScrollRequest);
      }
    });
  });

  describe("part-scoped review assignments", () => {
    beforeEach(() => {
      mockPathname = "/course/7/grade/assignments/42/submissions/99/files";
      mockSearch = "review_assignment_id=12&file_id=34";
      mockReviewAssignment = { id: 12, rubric_id: 1, submission_review_id: 88, completed_at: null };
      mockAssignedPartIds = [30];
    });

    it("keeps the review assignment for a request in an assigned part", () => {
      renderPanel();
      expect(screen.getByRole("link", { name: "View" })).toHaveAttribute(
        "href",
        "/course/7/grade/assignments/42/submissions/99/files?review_assignment_id=12&file_id=34#regrade-request-555"
      );
    });

    it("opens the full rubric for a request in a part the assignment hides", () => {
      mockRequests = [makeRequest({ rubric_check_id: 4 })];
      renderPanel();
      const href = screen.getByRole("link", { name: "View" }).getAttribute("href")!;
      const url = new URL(href, "http://localhost");
      expect(url.pathname).toBe("/course/7/grade/assignments/42/submissions/99/files");
      expect(url.hash).toBe("#regrade-request-555");
      // Same params as the sidebar's Full Rubric toggle: without ignore_review the provider would
      // auto-select the incomplete assignment again and hide the part.
      expect(url.searchParams.has("review_assignment_id")).toBe(false);
      expect(url.searchParams.get("ignore_review")).toBe("true");
      expect(url.searchParams.get("return_review_assignment_id")).toBe("12");
      expect(url.searchParams.get("selected_review_id")).toBe("88");
      expect(url.searchParams.get("file_id")).toBe("34");
    });

    it("opens the full rubric for a comment-backed request whose rubric_check_id is null on an unassigned part", () => {
      // Requests created by create_regrade_request store the backing comment id and leave
      // request.rubric_check_id null; the check must be resolved through the comment.
      for (const commentRef of [
        { submission_file_comment_id: 701 },
        { submission_comment_id: 801 },
        { submission_artifact_comment_id: 901 }
      ]) {
        mockRequests = [makeRequest({ rubric_check_id: null, ...commentRef })];
        const { unmount } = renderPanel();
        const href = screen.getByRole("link", { name: "View" }).getAttribute("href")!;
        const url = new URL(href, "http://localhost");
        expect(url.pathname).toBe("/course/7/grade/assignments/42/submissions/99/files");
        expect(url.hash).toBe("#regrade-request-555");
        expect(url.searchParams.has("review_assignment_id")).toBe(false);
        expect(url.searchParams.get("ignore_review")).toBe("true");
        expect(url.searchParams.get("return_review_assignment_id")).toBe("12");
        expect(url.searchParams.get("selected_review_id")).toBe("88");
        expect(url.searchParams.get("file_id")).toBe("34");
        unmount();
      }
    });

    it("keeps the review assignment for a comment-backed request in an assigned part", () => {
      mockRequests = [makeRequest({ rubric_check_id: null, submission_file_comment_id: 702 })];
      renderPanel();
      expect(screen.getByRole("link", { name: "View" })).toHaveAttribute(
        "href",
        "/course/7/grade/assignments/42/submissions/99/files?review_assignment_id=12&file_id=34#regrade-request-555"
      );
    });

    it("keeps the review assignment for a request on another rubric, which renders in full", () => {
      mockRequests = [makeRequest({ rubric_check_id: 5 })];
      renderPanel();
      expect(screen.getByRole("link", { name: "View" })).toHaveAttribute(
        "href",
        "/course/7/grade/assignments/42/submissions/99/files?review_assignment_id=12&file_id=34#regrade-request-555"
      );
    });

    it("keeps the review assignment when it covers the whole rubric", () => {
      mockRequests = [makeRequest({ rubric_check_id: 4 })];
      mockAssignedPartIds = [];
      renderPanel();
      expect(screen.getByRole("link", { name: "View" })).toHaveAttribute(
        "href",
        "/course/7/grade/assignments/42/submissions/99/files?review_assignment_id=12&file_id=34#regrade-request-555"
      );
    });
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

  it("parses regrade request IDs from #regrade-request-<id> hashes only", () => {
    expect(parseRegradeRequestIdFromHash("#regrade-request-555")).toBe(555);
    expect(parseRegradeRequestIdFromHash("")).toBeNull();
    expect(parseRegradeRequestIdFromHash(null)).toBeNull();
    expect(parseRegradeRequestIdFromHash("#other-555")).toBeNull();
    expect(parseRegradeRequestIdFromHash("#regrade-request-abc")).toBeNull();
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
    // Regex metacharacters in submissionId are matched literally, not as wildcards.
    expect(
      regradeRequestHrefFromSubmissionView("/course/7/assignments/42/submissions/9a9/results", {
        ...target,
        submissionId: "9.9"
      })
    ).toBe("/course/7/assignments/42/submissions/9.9/files#regrade-request-555");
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
      "/course/7/grade/assignments/42/submissions/99/results?review_assignment_id=12&file_id=34#regrade-request-555"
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

    it("stays on /survey for a survey-linked no-submission assignment", () => {
      expect(regradeRequestHrefFromSubmissionView("/course/7/assignments/42/submissions/99/survey", target, opts)).toBe(
        "/course/7/assignments/42/submissions/99/survey#regrade-request-555"
      );
      expect(
        regradeRequestHrefFromSubmissionView("/course/7/grade/assignments/42/submissions/99/survey", target, opts)
      ).toBe("/course/7/grade/assignments/42/submissions/99/survey#regrade-request-555");
    });

    it("goes to /grade from the bare submission root", () => {
      expect(regradeRequestHrefFromSubmissionView("/course/7/assignments/42/submissions/99", target, opts)).toBe(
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

  describe("isRegradeRequestOutsideReviewAssignment", () => {
    const base = { reviewAssignmentRubricId: 1, assignedRubricPartIds: [30], checkRubricId: 1, checkRubricPartId: 40 };

    it("is true only for an unassigned part of the assignment's own rubric", () => {
      expect(isRegradeRequestOutsideReviewAssignment(base)).toBe(true);
      expect(isRegradeRequestOutsideReviewAssignment({ ...base, checkRubricPartId: 30 })).toBe(false);
      expect(isRegradeRequestOutsideReviewAssignment({ ...base, checkRubricId: 2 })).toBe(false);
      expect(isRegradeRequestOutsideReviewAssignment({ ...base, assignedRubricPartIds: [] })).toBe(false);
      expect(isRegradeRequestOutsideReviewAssignment({ ...base, reviewAssignmentRubricId: undefined })).toBe(false);
    });

    it("keeps the assignment while the check or its criteria are unknown", () => {
      expect(isRegradeRequestOutsideReviewAssignment({ ...base, checkRubricId: undefined })).toBe(false);
      expect(isRegradeRequestOutsideReviewAssignment({ ...base, checkRubricPartId: null })).toBe(false);
    });
  });
});
